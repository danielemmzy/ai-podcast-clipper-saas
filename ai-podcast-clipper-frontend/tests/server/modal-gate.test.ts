import test from "node:test";
import assert from "node:assert/strict";

import {
  createModalDispatchGate,
} from "../../src/server/modal-gate.ts";
import type {
  ConfirmationStore,
  DashboardConfirmation,
  ModalLedgerStore,
} from "../../src/server/modal-gate.ts";

const NOW = Date.UTC(2026, 1, 15, 12, 0, 0); // 2026-02-15T12:00:00Z
const ANCHOR = "2026-01-10T00:00:00.000Z";
const FEBRUARY_10 = Date.UTC(2026, 1, 10);

interface Recorded {
  periodStart: Date;
  gpuSeconds: number;
  usdSpent: number;
}

class FakeLedger implements ModalLedgerStore {
  monthToDate = 0;
  recorded: Recorded[] = [];
  reads = 0;
  failOnRead = false;

  async monthToDateUsd(_periodStart: Date): Promise<number> {
    this.reads += 1;
    if (this.failOnRead) throw new Error("ledger should not have been read");
    return this.monthToDate;
  }

  async record(input: Recorded): Promise<void> {
    this.recorded.push(input);
  }
}

interface Row {
  id: string;
  sourceId: string;
  sectionId: string | null;
  estimatedCostUsd: number;
  estimatedRuntimeSec: number;
  consumedAt: number | null;
}

class FakeConfirmations implements ConfirmationStore {
  rows: Row[] = [];
  /** When set, every read returns the same row even after it was consumed. */
  frozen: DashboardConfirmation | null = null;
  lookups: { sourceId: string; sectionId: string | null }[] = [];

  async findUnconsumed(input: {
    sourceId: string;
    sectionId: string | null;
  }): Promise<DashboardConfirmation | null> {
    this.lookups.push(input);
    if (this.frozen !== null) return this.frozen;

    const row = this.rows.find(
      (candidate) =>
        candidate.sourceId === input.sourceId &&
        candidate.sectionId === input.sectionId &&
        candidate.consumedAt === null,
    );
    if (row === undefined) return null;
    return {
      id: row.id,
      estimatedCostUsd: row.estimatedCostUsd,
      estimatedRuntimeSec: row.estimatedRuntimeSec,
    };
  }

  async consume(id: string, now: number): Promise<boolean> {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row === undefined || row.consumedAt !== null) return false;
    row.consumedAt = now;
    return true;
  }

  add(overrides: Partial<Row> = {}): Row {
    const row: Row = {
      id: `approval-${this.rows.length + 1}`,
      sourceId: "source-1",
      sectionId: null,
      estimatedCostUsd: 1,
      estimatedRuntimeSec: 3_600,
      consumedAt: null,
      ...overrides,
    };
    this.rows.push(row);
    return row;
  }
}

function setup(options: { anchor?: string | null; capUsd?: number } = {}) {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();
  const gate = createModalDispatchGate({
    ledger,
    confirmations,
    anchor: options.anchor === undefined ? ANCHOR : options.anchor,
    ...(options.capUsd === undefined ? {} : { capUsd: options.capUsd }),
    now: () => NOW,
  });
  return { ledger, confirmations, gate };
}

const AUTHORIZE = {
  sourceId: "source-1",
  estimateUsd: 0.2,
  gpuSeconds: 369,
};

/* ------------------------------------------------------------------- tests */

test("a confirmed dispatch under the cap is authorized and consumed", async () => {
  const { ledger, confirmations, gate } = setup();
  ledger.monthToDate = 1;
  const row = confirmations.add();

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.approvalId, row.id);
    assert.equal(result.periodStart, FEBRUARY_10);
    assert.equal(result.remainingUsd, 23);
  }
  assert.equal(row.consumedAt, NOW);
});

test("an approval is one-shot: the next dispatch needs a new one", async () => {
  const { confirmations, gate } = setup();
  confirmations.add();

  const first = await gate.authorize(AUTHORIZE);
  const second = await gate.authorize(AUTHORIZE);

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.reason, "no-dashboard-confirmation");
});

test("two dispatches racing for one approval produce exactly one winner", async () => {
  const { confirmations, gate } = setup();
  const row = confirmations.add();
  // Both calls observe the same unconsumed row; only the CAS can decide.
  confirmations.frozen = {
    id: row.id,
    estimatedCostUsd: row.estimatedCostUsd,
    estimatedRuntimeSec: row.estimatedRuntimeSec,
  };

  const results = await Promise.all([
    gate.authorize(AUTHORIZE),
    gate.authorize(AUTHORIZE),
  ]);

  assert.equal(results.filter((result) => result.ok).length, 1);
  const refused = results.find((result) => !result.ok);
  assert.ok(refused !== undefined);
  if (refused !== undefined && !refused.ok) {
    assert.match(refused.message, /already used/);
  }
});

test("no confirmation means the ledger is consulted but nothing is spent", async () => {
  const { ledger, gate } = setup();
  ledger.monthToDate = 3;

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "no-dashboard-confirmation");
  assert.equal(ledger.recorded.length, 0);
});

test("a dispatch over the cap is refused and the approval is not burned", async () => {
  const { ledger, confirmations, gate } = setup();
  ledger.monthToDate = 23.9;
  const row = confirmations.add();

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "cap-exceeded");
  assert.equal(row.consumedAt, null, "a refusal must not spend the confirmation");
  assert.equal(ledger.recorded.length, 0);
});

test("an approval for less than the estimate does not authorise the dispatch", async () => {
  const { confirmations, gate } = setup();
  const row = confirmations.add({ estimatedCostUsd: 0.1 });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "approval-does-not-cover-estimate");
  assert.equal(row.consumedAt, null);
});

test("a missing anchor pauses before the ledger or an approval is touched", async () => {
  const { ledger, confirmations, gate } = setup({ anchor: null });
  ledger.failOnRead = true;
  const row = confirmations.add();

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "anchor-unset");
  assert.equal(ledger.reads, 0);
  assert.equal(row.consumedAt, null);
});

test("an approval above $24 at construction is a loud error", () => {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();

  assert.throws(
    () =>
      createModalDispatchGate({
        ledger,
        confirmations,
        capUsd: 25,
        anchor: ANCHOR,
      }),
    RangeError,
  );
});

test("a lower cap is honoured", async () => {
  const { ledger, confirmations, gate } = setup({ capUsd: 0.25 });
  ledger.monthToDate = 0.1;
  confirmations.add({ estimatedCostUsd: 1 });
  confirmations.add({ estimatedCostUsd: 1 });

  const allowed = await gate.authorize({ ...AUTHORIZE, estimateUsd: 0.15 });
  assert.equal(allowed.ok, true);

  const refused = await gate.authorize({ ...AUTHORIZE, estimateUsd: 0.2 });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, "cap-exceeded");
});

test("recordMeasured writes the measured cost into the authorized period", async () => {
  const { ledger, gate } = setup();

  const result = await gate.recordMeasured({
    periodStart: FEBRUARY_10,
    gpuSeconds: 300,
  });

  assert.deepEqual(result, { usdSpent: 0.1626 });
  assert.equal(ledger.recorded.length, 1);
  assert.equal(ledger.recorded[0]!.periodStart.getTime(), FEBRUARY_10);
  assert.equal(ledger.recorded[0]!.gpuSeconds, 300);
  assert.equal(ledger.recorded[0]!.usdSpent, 0.1626);
});

test("recordMeasured can price a T4 dispatch", async () => {
  const { ledger, gate } = setup();

  const result = await gate.recordMeasured({
    periodStart: FEBRUARY_10,
    gpuSeconds: 300,
    gpu: "T4",
  });

  assert.deepEqual(result, { usdSpent: 0.0492 });
  assert.equal(ledger.recorded[0]!.usdSpent, 0.0492);
});

test("the section is part of the confirmation lookup", async () => {
  const { confirmations, gate } = setup();
  confirmations.add({ sectionId: null });

  const result = await gate.authorize({ ...AUTHORIZE, sectionId: "section-9" });

  assert.equal(result.ok, false);
  assert.deepEqual(confirmations.lookups, [
    { sourceId: "source-1", sectionId: "section-9" },
  ]);
});
