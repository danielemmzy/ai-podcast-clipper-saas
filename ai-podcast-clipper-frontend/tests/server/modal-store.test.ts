import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import {
  MODAL_PROVIDER,
  createPrismaConfirmationStore,
  createPrismaModalLedgerStore,
} from "../../src/server/modal-store.ts";

interface LedgerCall {
  where: { provider_periodStart: { provider: string; periodStart: Date } };
  create: Record<string, unknown>;
  update: Record<string, unknown>;
}

class FakeQuotaLedger {
  row: { usdSpent: unknown } | null = null;
  findCalls: unknown[] = [];
  upserts: LedgerCall[] = [];

  async findUnique(call: unknown): Promise<{ usdSpent: unknown } | null> {
    this.findCalls.push(call);
    return this.row;
  }

  async upsert(call: LedgerCall): Promise<unknown> {
    this.upserts.push(call);
    return call;
  }
}

interface ApprovalCall {
  where: Record<string, unknown>;
  data?: { consumedAt: Date };
}

class FakeApproval {
  row: { id: string; estimatedCostUsd: unknown; estimatedRuntimeSec: number } | null =
    null;
  findCalls: ApprovalCall[] = [];
  updates: ApprovalCall[] = [];
  updateCount = 1;

  async findFirst(call: ApprovalCall): Promise<typeof this.row> {
    this.findCalls.push(call);
    return this.row;
  }

  async updateMany(call: ApprovalCall): Promise<{ count: number }> {
    this.updates.push(call);
    return { count: this.updateCount };
  }
}

const PERIOD = new Date("2026-02-10T00:00:00.000Z");
const NOW = Date.UTC(2026, 1, 15, 12, 0, 0);

function ledgerSetup() {
  const table = new FakeQuotaLedger();
  const store = createPrismaModalLedgerStore({
    quotaLedger: table,
  } as unknown as PrismaClient);
  return { table, store };
}

function approvalSetup() {
  const table = new FakeApproval();
  const store = createPrismaConfirmationStore({
    approval: table,
  } as unknown as PrismaClient);
  return { table, store };
}

/* ------------------------------------------------------------------ ledger */

test("a period with no row is zero spend, not an error", async () => {
  const { table, store } = ledgerSetup();

  assert.equal(await store.monthToDateUsd(PERIOD), 0);
  assert.deepEqual(table.findCalls[0], {
    where: {
      provider_periodStart: { provider: MODAL_PROVIDER, periodStart: PERIOD },
    },
    select: { usdSpent: true },
  });
});

test("a Decimal, a string and a number all read back as a number", async () => {
  const { table, store } = ledgerSetup();

  table.row = { usdSpent: { toNumber: () => 1.2345 } };
  assert.equal(await store.monthToDateUsd(PERIOD), 1.2345);

  table.row = { usdSpent: "2.5" };
  assert.equal(await store.monthToDateUsd(PERIOD), 2.5);

  table.row = { usdSpent: 0.75 };
  assert.equal(await store.monthToDateUsd(PERIOD), 0.75);

  table.row = { usdSpent: null };
  assert.equal(await store.monthToDateUsd(PERIOD), 0);
});

test("record creates the period row and otherwise increments it", async () => {
  const { table, store } = ledgerSetup();

  await store.record({ periodStart: PERIOD, gpuSeconds: 300, usdSpent: 0.1626 });

  const call = table.upserts[0]!;
  assert.deepEqual(call.where, {
    provider_periodStart: { provider: MODAL_PROVIDER, periodStart: PERIOD },
  });
  assert.deepEqual(call.create, {
    provider: MODAL_PROVIDER,
    periodStart: PERIOD,
    gpuSeconds: 300,
    usdSpent: 0.1626,
    requests: 1,
  });
  assert.deepEqual(call.update, {
    gpuSeconds: { increment: 300 },
    usdSpent: { increment: 0.1626 },
    requests: { increment: 1 },
  });
});

test("record refuses a negative or non-finite measurement before the write", async () => {
  const { table, store } = ledgerSetup();

  await assert.rejects(
    () => store.record({ periodStart: PERIOD, gpuSeconds: -1, usdSpent: 1 }),
    RangeError,
  );
  await assert.rejects(
    () => store.record({ periodStart: PERIOD, gpuSeconds: 1, usdSpent: Number.NaN }),
    RangeError,
  );
  assert.equal(table.upserts.length, 0);
});

/* ------------------------------------------------------------ confirmations */

test("the confirmation lookup is scoped to an approved, unconsumed Modal row", async () => {
  const { table, store } = approvalSetup();
  table.row = {
    id: "approval-1",
    estimatedCostUsd: { toNumber: () => 0.8 },
    estimatedRuntimeSec: 1_800,
  };

  const found = await store.findUnconsumed({
    sourceId: "source-1",
    sectionId: null,
  });

  assert.deepEqual(found, {
    id: "approval-1",
    estimatedCostUsd: 0.8,
    estimatedRuntimeSec: 1_800,
  });
  assert.deepEqual(table.findCalls[0], {
    where: {
      sourceId: "source-1",
      sectionId: null,
      kind: "MODAL_SECTION",
      approvedAt: { not: null },
      consumedAt: null,
    },
    orderBy: { approvedAt: "asc" },
    select: {
      id: true,
      estimatedCostUsd: true,
      estimatedRuntimeSec: true,
    },
  });
});

test("a section approval is looked up by its section, not the source-wide row", async () => {
  const { table, store } = approvalSetup();

  const found = await store.findUnconsumed({
    sourceId: "source-1",
    sectionId: "section-9",
  });

  assert.equal(found, null);
  assert.equal(
    (table.findCalls[0]!.where as { sectionId: unknown }).sectionId,
    "section-9",
  );
});

test("consume is a compare-and-set that cannot spend twice", async () => {
  const { table, store } = approvalSetup();

  assert.equal(await store.consume("approval-1", NOW), true);

  const call = table.updates[0]!;
  assert.deepEqual(call.where, {
    id: "approval-1",
    kind: "MODAL_SECTION",
    approvedAt: { not: null },
    consumedAt: null,
  });
  assert.deepEqual(call.data, { consumedAt: new Date(NOW) });

  table.updateCount = 0;
  assert.equal(await store.consume("approval-1", NOW), false);
});
